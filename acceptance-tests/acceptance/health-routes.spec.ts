import { makeClient } from '@pellerex/testing/acceptance';

const HEALTH_ROUTES = ['health/startup', 'health/live', 'health/ready'];

// The health routes the platform asks to know the app has started, is alive and
// is ready. Acceptance only: the platform's probes reach a deployed app
// directly, while a request through the platform's gateway to a health route
// gets the gateway's own answer. So these routes can be tested only where the
// tests reach the app directly, on a local copy.
test('the app answers healthy on its three health routes', async () => {
  const client = makeClient();

  for (const route of HEALTH_ROUTES) {
    console.log(`Asking ${route} whether the app is healthy`);
    const reply = await client.get(route);

    expect(reply.status).toBe(200);
    expect(reply.text).toBe('Healthy');
  }
});
