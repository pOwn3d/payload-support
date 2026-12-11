// Stand-in for the host's `@payload-config`: the portal pages hand it to
// `getPayload`, which returns the instance the test has already booted.
export default Promise.resolve(undefined as never)
