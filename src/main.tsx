import ReactDOM from "react-dom/client";
import "@fontsource-variable/dm-sans";
import "@fontsource-variable/manrope";
import "./styles.css";
// The product home styles come after the shared rules so that they win over those of equal weight.
import "./home/home.css";
import { App } from "./workspace";

ReactDOM.createRoot(document.getElementById("root")!).render(<App />);
