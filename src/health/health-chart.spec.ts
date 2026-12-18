import { readFileSync } from 'fs';
import { join } from 'path';

const HELM = join(__dirname, '../../infrastructure/Helm');
const CHART = join(HELM, 'templates/deployment.yaml');

/**
 * Every "key: value" line under one Kubernetes check of the chart, with the
 * nesting dropped ("path", "periodSeconds"). The chart is a Helm template, not
 * plain YAML, so it is read as text.
 */
function probeSettings(chart: string[], probe: string): Record<string, string> {
  const start = chart.findIndex((line) => line.trim() === `${probe}:`);
  expect(start).toBeGreaterThanOrEqual(0);
  const indent = chart[start].indexOf(probe);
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

  it('waits up to 2 minutes for the first health test', () => {
    expect(probeSettings(chart, 'startupProbe')).toEqual({
      path: '/health/startup',
      port: 'http',
      periodSeconds: '5',
      failureThreshold: '24',
    });
  });

  it('takes the pod out of traffic after two failed tests', () => {
    expect(probeSettings(chart, 'readinessProbe')).toEqual({
      path: '/health/ready',
      port: 'http',
      periodSeconds: '60',
      timeoutSeconds: '5',
      failureThreshold: '2',
    });
  });

  it('restarts the pod after 5 minutes of failed tests', () => {
    expect(probeSettings(chart, 'livenessProbe')).toEqual({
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

  it('gives the pod no key to the cluster, which the app never uses', () => {
    const indentOf = (line: string): number =>
      line.length - line.trimStart().length;
    const account = chart.findIndex((line) =>
      line.trim().startsWith('serviceAccountName:'),
    );
    expect(account).toBeGreaterThanOrEqual(0);
    const token = chart.filter((line) =>
      line.trim().startsWith('automountServiceAccountToken:'),
    );

    expect(token).toEqual([
      `${' '.repeat(indentOf(chart[account]))}automountServiceAccountToken: false`,
    ]);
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
