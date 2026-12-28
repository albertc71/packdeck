declare module "prismjs/components/prism-core.js" {
  export type PrismToken = { type: string; alias?: string | string[]; content: string | PrismToken | Array<string | PrismToken> }
  const Prism: {
    languages: Record<string, object | undefined>
    tokenize(text: string, grammar: object): Array<string | PrismToken>
  }
  export default Prism
}
declare module "prismjs/components/*"
