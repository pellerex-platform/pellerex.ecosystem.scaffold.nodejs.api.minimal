import { readFileSync } from 'fs';
import { join } from 'path';

const HELM = join(__dirname, '../../infrastructure/Helm');
const CHART = join(HELM, 'templates/deployment.yaml');

/**
 * Every "key: value" line under one setting of the chart, such as a Kubernetes
 * check or the wait before the app stops, with the nesting dropped ("path",
 * "periodSeconds"). The chart is a Helm template, not plain YAML, so it is read
 * as text.
 */
function settingsUnder(
  chart: string[],
  setting: string,
): Record<string, string> {
  const start = chart.findIndex((line) => line.trim() === `${setting}:`);
  expect(start).toBeGreaterThanOrEqual(0);
  const indent = chart[start].indexOf(setting);
  const settings: Record<string, string> = {};
  for (const line of chart.slice(start + 1)) {
    if (line.length - line.trimStart().length <= indent) {
      break;
    }
    const [key, ...rest] = line.trim().split(':');
    const value = rest.join(':').trim();
    if (value !== '') {
      settings[key] = value;
    }
  }
  return settings;
}

/** The settings under autoscaling in a values file. */
function autoscalingSettings(values: string[]): Record<string, string> {
  const start = values.indexOf('autoscaling:');
  expect(start).toBeGreaterThanOrEqual(0);
  const settings: Record<string, string> = {};
  for (const line of values.slice(start + 1)) {
    if (!line.startsWith('  ')) {
      break;
    }
    const [key, ...rest] = line.trim().split(':');
    settings[key] = rest.join(':').trim();
  }
  return settings;
}

function readValuesFile(environment: string): string[] {
  return readFileSync(join(HELM, `values.${environment}.yaml`), 'utf8').split(
    '\n',
  );
}

// The chart's Kubernetes checks act on the health test, which runs once a
// minute: out of traffic after two failed tests, restarted after five, about 5
// minutes, and an answer that takes over 5 seconds counts as failed.
describe('the chart', () => {
  const chart = readFileSync(CHART, 'utf8').split('\n');
  const indentOf = (line: string): number =>
    line.length - line.trimStart().length;
  /** The chart's lines that set this key, wherever they sit. */
  const linesSetting = (key: string): string[] =>
    chart.filter((line) => line.trim().startsWith(`${key}:`));
  /** The indent of the first line that sets this key. */
  const indentOfSetting = (key: string): string => {
    const at = chart.findIndex((line) => line.trim().startsWith(`${key}:`));
    expect(at).toBeGreaterThanOrEqual(0);
    return ' '.repeat(indentOf(chart[at]));
  };

  it('waits up to 2 minutes for the first health test', () => {
    expect(settingsUnder(chart, 'startupProbe')).toEqual({
      path: '/health/startup',
      port: 'http',
      periodSeconds: '5',
      failureThreshold: '24',
    });
  });

  it('takes the pod out of traffic after two failed tests', () => {
    expect(settingsUnder(chart, 'readinessProbe')).toEqual({
      path: '/health/ready',
      port: 'http',
      periodSeconds: '60',
      timeoutSeconds: '5',
      failureThreshold: '2',
    });
  });

  // A database that is down never takes a pod out of traffic or restarts it.
  it('has no Kubernetes check that calls the database check', () => {
    expect(chart.filter((line) => line.includes('/health/database'))).toEqual(
      [],
    );
  });

  it('restarts the pod after 5 minutes of failed tests', () => {
    expect(settingsUnder(chart, 'livenessProbe')).toEqual({
      path: '/health/live',
      port: 'http',
      periodSeconds: '60',
      timeoutSeconds: '5',
      failureThreshold: '5',
    });
  });

  it.each([
    ['production', '2'],
    ['staging', '2'],
    ['qualityassurance', '1'],
  ])(
    'keeps the autoscaler off in %s, never below the copies the app runs',
    (environment, copies) => {
      const values = readValuesFile(environment);

      expect(values).toContain(`replicaCount: ${copies}`);
      expect(autoscalingSettings(values)).toEqual({
        enabled: 'false',
        minReplicas: copies,
        maxReplicas: '4',
        targetCPUAverageValue: '150m',
      });
    },
  );

  // Kubernetes allows 63 characters in the name of a volume and of a container.
  // The vault's volume has a fixed name, as it only has to be unique in the
  // app's own pod, and the container's name is cut.
  it.each(['production', 'staging', 'qualityassurance'])(
    'has names that fit in %s when the app and its app space have 40 characters each',
    (environment) => {
      const longAppName = `${'a'.repeat(40)}-${'b'.repeat(40)}`;
      const start = '- name: ';
      const names = readValuesFile(environment)
        .map((line) =>
          line.trim().replaceAll('RepoUniqueNormalisedIdentifier', longAppName),
        )
        .filter((line) => line.startsWith(start))
        .map((line) => line.slice(start.length).replaceAll('"', ''));

      expect(names.filter((name) => name === 'keyvault-volume')).toHaveLength(
        2,
      );
      expect(names.filter((name) => name.length > 63)).toEqual([]);
      expect(chart).toContain(
        '        - name: {{ .Chart.Name | trunc 63 | trimSuffix "-" }}',
      );
    },
  );

  it('gives the pod no key to the cluster, which the app never uses', () => {
    expect(linesSetting('automountServiceAccountToken')).toEqual([
      `${indentOfSetting('serviceAccountName')}automountServiceAccountToken: false`,
    ]);
  });

  // A pod that leaves (an update, a scale down) waits 15 seconds before the app
  // is told to stop, so the front door stops sending to it and the calls it
  // holds finish with their records; it has 120 seconds in all, as the platform
  // charts (the owner's A of 19 Dec 2026).
  it('gives a pod that leaves 120 seconds in all, set once for the whole pod', () => {
    expect(linesSetting('terminationGracePeriodSeconds')).toEqual([
      `${indentOfSetting('serviceAccountName')}terminationGracePeriodSeconds: 120`,
    ]);
  });

  it('waits 15 seconds before the app is told to stop, so the calls it holds finish first', () => {
    expect(linesSetting('lifecycle')).toEqual([
      `${indentOfSetting('imagePullPolicy')}lifecycle:`,
    ]);
    expect(linesSetting('preStop')).toHaveLength(1);
    expect(settingsUnder(chart, 'preStop')).toEqual({ seconds: '15' });
  });

  // The shard's node collector (src/telemetry/node-collector.ts): no values file
  // names one until a shard's values set it, and the chart writes its address
  // into the pod only when one is named, so an app with none sends no OTLP.
  it.each(['production', 'staging', 'qualityassurance'])(
    'names no node collector in %s, so the app sends no OTLP there',
    (environment) => {
      expect(
        readValuesFile(environment).filter((line) =>
          line.startsWith('nodeCollectorEndpoint:'),
        ),
      ).toEqual(['nodeCollectorEndpoint: ""']);
    },
  );

  it('gives the pod the node collector address only when the values name one, beside its other settings', () => {
    const at = chart.findIndex(
      (line) => line.trim() === '{{- with .Values.nodeCollectorEndpoint }}',
    );
    expect(at).toBeGreaterThanOrEqual(0);
    expect(chart.slice(at, at + 4).map((line) => line.trim())).toEqual([
      '{{- with .Values.nodeCollectorEndpoint }}',
      '- name: OTEL_EXPORTER_OTLP_ENDPOINT',
      'value: {{ . | quote }}',
      '{{- end }}',
    ]);
    expect(
      chart.filter((line) => line.includes('OTEL_EXPORTER_OTLP_ENDPOINT')),
    ).toHaveLength(1);
    expect(indentOf(chart[at + 1])).toBe(
      indentOf(
        chart.find((line) => line.trim() === '- name: {{ $v.name | quote }}') ??
          '',
      ),
    );
  });

  it('has an autoscaler that acts on every setting the values files give it', () => {
    const autoscaler = readFileSync(join(HELM, 'templates/hpa.yaml'), 'utf8');

    for (const setting of Object.keys(
      autoscalingSettings(readValuesFile('production')),
    )) {
      expect(autoscaler).toContain(`.Values.autoscaling.${setting} }}`);
    }
  });
});

// The release file names what the cluster installs the app as, once for each
// environment. The setup fills the mark in with the app's own name, hyphens
// kept, so no two apps of an app space are installed under one name.
describe('the release file', () => {
  it('installs the app under a name of its own in every environment', () => {
    const releaseFile = readFileSync(
      join(__dirname, '../../.github/workflows/cd.yaml'),
      'utf8',
    );
    const installedNames = releaseFile
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('helm_release_name'));

    expect(installedNames).toEqual(
      Array(3).fill('helm_release_name: "<managed-service-name>-app"'),
    );
  });
});
