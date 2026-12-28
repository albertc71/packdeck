// What draws nothing or turns text around. Tabs, line feeds, a carriage return before a line feed and the selectors
// that only pick how an emoji looks are not among them.
export const HIDDEN = /\r(?!\n)|(?![\t\n\r\uFE00-\uFE0F])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu

export const hiddenName = (code: number) => `\\u{${code.toString(16)}}`

// For a label that is made of code, such as a command used as a name.
export const visible = (text: string) => text.replace(HIDDEN, (found) => hiddenName(found.codePointAt(0)!))
