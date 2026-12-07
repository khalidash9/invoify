/**
 * Next sets `globalThis.AsyncLocalStorage` when it starts, and the request
 * scope that `after` reads is built on it. Import this before anything from
 * `next` in a script that has to run code inside such a scope: without it the
 * scope cannot be entered (outside one, `after` just reports that it is not in
 * a request, which is all the other scripts need).
 */

import { AsyncLocalStorage } from "node:async_hooks";

(globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage =
    AsyncLocalStorage;
