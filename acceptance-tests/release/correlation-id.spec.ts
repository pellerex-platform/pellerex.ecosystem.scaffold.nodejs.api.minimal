import { makeClient, nameRecord } from '@pellerex/testing/acceptance';

const CORRELATION_ID_HEADER = 'X-Correlation-Id';

// A caller's correlation id, which ties every log line of its request together.
// Release only: it guards the path a deployed caller's request takes, through
// the platform's gateway to the app and back, so a support engineer can find a
// call in the logs by the id its caller holds. On a local copy there is no
// gateway, and the sample route's test already covers the app.
test("a caller's correlation id comes back on the reply", async () => {
  // The id is named like a record the run creates, so the app's logs show the
  // run's id.
  const correlationId = nameRecord('cid');
  console.log(`Calling the sample route as ${correlationId}`);
  const reply = await makeClient().get('v1/hello', {
    headers: { [CORRELATION_ID_HEADER]: correlationId },
  });

  expect(reply.status).toBe(200);
  expect(reply.headers.get(CORRELATION_ID_HEADER)).toBe(correlationId);
});
