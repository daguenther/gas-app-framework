# Third-Party Notices

As of **`v1.0.1`**, `gas-app-framework` and its release archives ship **zero third-party runtime code** — everything in this repository is first-party code licensed under the [MIT License](LICENSE).

## Optional External Dependency: Alpine.js

If you opt in to using [Alpine.js](https://alpinejs.dev/) (via the official CDN `<script>` tag or by running `npm run fetch:alpine`, which downloads directly from jsDelivr into gitignored local files), Alpine.js and the Vue 3 packages it bundles remain governed by their own MIT licenses:

- **Alpine.js** — MIT License, Copyright © 2019–present Caleb Porzio and contributors ([github.com/alpinejs/alpine](https://github.com/alpinejs/alpine))
- **`@vue/shared` & `@vue/reactivity`** (bundled inside Alpine.js) — MIT License, Copyright (c) 2018-present Yuxi (Evan) You and Vue contributors ([github.com/vuejs/core](https://github.com/vuejs/core))

## Historical Note (`v1.0.0`)

The archived `v1.0.0` release included an optional vendored copy of Alpine.js v3.17.6 (which bundled `@vue/shared` v3.5.41 and `@vue/reactivity` v3.5.41), redistributed under the MIT License notices below:

```text
Alpine.js
Copyright © 2019–present Caleb Porzio and contributors
MIT License

@vue/shared v3.5.41 & @vue/reactivity v3.5.41
Copyright (c) 2018-present Yuxi (Evan) You and Vue contributors
MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
