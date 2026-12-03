import { render } from "preact";
import "@vscode/codicons/dist/codicon.css";
import "./styles.css";
import { App } from "./App.tsx";
import { createTranslator, DEFAULT_LOCALE, PRODUCT_DISPLAY_NAME, setDocumentLocale } from "./i18n/index.ts";

setDocumentLocale(DEFAULT_LOCALE);
document.title = createTranslator(DEFAULT_LOCALE)("app.opening", { productName: PRODUCT_DISPLAY_NAME });

render(<App />, document.getElementById("root")!);
