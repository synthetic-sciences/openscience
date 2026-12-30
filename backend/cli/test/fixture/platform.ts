/** Report another platform until disposed. Only `process.platform` changes. */
export function asPlatform(value: NodeJS.Platform) {
  const original = Object.getOwnPropertyDescriptor(process, "platform")!
  Object.defineProperty(process, "platform", { ...original, value })
  return { [Symbol.dispose]: () => void Object.defineProperty(process, "platform", original) }
}
