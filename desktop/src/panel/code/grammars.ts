// Import order matters: the core must be global before a grammar runs, and a grammar after the ones it extends.
import "./prism-quiet.ts"
import Prism from "./prism-global.ts"
import "prismjs/components/prism-markup.js"
import "prismjs/components/prism-clike.js"
import "prismjs/components/prism-javascript.js"
import "prismjs/components/prism-typescript.js"
import "prismjs/components/prism-bash.js"
import "prismjs/components/prism-powershell.js"
import "prismjs/components/prism-python.js"
import "prismjs/components/prism-ruby.js"
import "prismjs/components/prism-perl.js"
import "prismjs/components/prism-json.js"
import "prismjs/components/prism-yaml.js"
import "prismjs/components/prism-toml.js"
import "prismjs/components/prism-markdown.js"
import "prismjs/components/prism-diff.js"

export default Prism
