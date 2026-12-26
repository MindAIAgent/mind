/** A stylesheet imported with `with { type: "text" }` is its text: Bun puts it inside the compiled program. */
declare module "*.css" {
  const text: string;
  export default text;
}

/** An SVG imported the same way: its source, for a data URI. */
declare module "*.svg" {
  const text: string;
  export default text;
}
