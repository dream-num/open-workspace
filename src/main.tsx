import ReactDOM from "react-dom/client";
import "@fontsource-variable/dm-sans";
import "@fontsource-variable/manrope";
import "./styles.css";
import "./theme-google.css";
// The product home styles come last so that they win over the shared rules of equal weight.
import "./home/home.css";
import { App } from "./workspace";

ReactDOM.createRoot(document.getElementById("root")!).render(<App />);
