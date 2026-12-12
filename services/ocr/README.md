# Local OCR for Knowledge

This optional Node 24 service invokes the CPU build of [qppocr 0.5.0](https://github.com/qinwenhui/qppocr/releases/tag/v0.5.0), a Rust implementation of PP-OCRv6. It needs no Python installation, native development tools or GPU. Install it separately on every API and indexing worker host using the same loopback port. Keep the listener, model directory, executable and temporary storage private to the deployment. Only use a trusted host or an isolated network namespace. Other local processes able to bind the configured port must be trusted to handle file contents.

## Install

1. Download the matching CPU archive from the release above for Windows x64, Linux x64 or arm64, or macOS x64 or arm64. Compare its SHA-256 with the published asset digest before extracting it. Keep the license and notices. The Windows executable is about 2 MB.
2. In this directory, run `pnpm install --frozen-lockfile` and `node main.ts fetch /private/ocr/models`. The installer verifies both model files and the character dictionary for each tier against [their digests](models.ts). The three tiers take about 176 MB together. For offline operation copy the prepared service, binary and models to the matching host. Startup verifies all three tiers without downloading anything.
3. Run `node main.ts serve /private/ocr/models /private/ocr/qppocr 8791`. Substitute the actual paths and port. On Windows supply the full path to `qppocr.exe`. Run as an unprivileged account with a private temporary directory, memory and CPU limits and no outbound network access.
4. Set `WORKSPACE_OCR_PORT=8791` on the workspace API and worker processes and restart them. For residency restrictions also set `WORKSPACE_OCR_REGION` to the processing region ID. Local mode always uses IPv4 loopback. A deployment using containers needs a shared network namespace for the workspace process and the OCR service.
5. In **Admin › Apps › Knowledge**, choose **Local** and the model. **Test OCR connection** checks the selected listener and installed model tier. Verify recognition by uploading an image with a distinctive word and searching for that word. Switch to **Off** before removing the service.

## Choosing a model

The [PaddleOCR benchmark](https://github.com/PaddlePaddle/PaddleOCR/blob/main/docs/version3.x/algorithm/PP-OCRv6/PP-OCRv6.md) reports overall recognition accuracy as a weighted average across 15 scenarios. Its time column measures the complete upstream pipeline on Xeon 8350C with OpenVINO. Measure the Rust service on representative files before planning capacity.

| Model | ONNX files | Overall accuracy | Screen text | Upstream ms/image |
| --- | ---: | ---: | ---: | ---: |
| Tiny | 6.2 MB | 73.5% | 71.2% | 200 |
| Small (initial choice) | 31 MB | 81.3% | 79.7% | 590 |
| Medium | 138.6 MB | 83.2% | 82.5% | 1,400 |

The service accepts PNG, JPEG, BMP and eligible scanned PDF pages. It renders only requested pages with the local PDFium WebAssembly module. It skips orientation classification. Each request runs alone, using two inference threads per image and a fresh process per page. Intermediate files are removed after use. A busy worker gets HTTP 429 and retries through the workspace queue. A large scan can exceed the 29-second service budget. Unsupported or unavailable recognition leaves the file name and selectable PDF text searchable. Local mode never tries a remote provider.

Run `node --test service.test.ts` here and `node scripts/licenses.mjs --service services/ocr` from the repository root. For distribution retain the upstream [licenses and notices](../../docs/licenses.md) for the optional service, models and tools.
