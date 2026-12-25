import { makeClient } from '@pellerex/testing/acceptance';

// The app's sample route. It is in shared, so it runs in both sets: one light
// request that creates nothing, so it is safe against the live app, and true
// wherever the app runs.
test('the sample route answers with its message', async () => {
  console.log('Asking the sample route for its message');
  const reply = await makeClient().get('v1/hello');

  expect(reply.status).toBe(200);
  expect(reply.json()).toEqual({
    message: 'Hello from the Pellerex NestJS managed-API scaffold',
  });
});
