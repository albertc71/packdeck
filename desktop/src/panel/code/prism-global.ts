// Prism's grammar files are plain scripts that add themselves to a global named Prism.
import Prism from "prismjs/components/prism-core.js"

;(globalThis as { Prism?: unknown }).Prism = Prism

export default Prism
