import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();
// React's act() warnings need this flag under a non-browser test runner.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
