# 0103 Pictures are decoded and drawn on the optional covers service, with the canvas Chrome draws with

Date: 2026-12-11. Status: accepted by the owner on 2026-12-12. Applies [decision 0016](0016-heavy-work-optional-and-queued.md) (heavy work is optional and queued), [decision 0019](0019-licenses.md) (licenses) and [decision 0005](0005-public-releases-only.md) (public releases only). Settles the 24 MB left open after [decision 0093](0093-one-drive-file-parts-and-one-picker.md). Extends [decision 0092](0092-image-editor-in-phase-1.md), whose editor took neither TIFF nor HEIC.

## Context

The image editor draws its result in the browser. A program has none, so `media.image.export`, the small picture of a file a program changed, and a TIFF as a source need something on the server that decodes pictures and draws them. It has to give what the page gives for the same content, be under a license the rule allows with everything inside it, add no weight to the main install, and withstand files made to break it.

Libraries that read many formats bundle codecs of others, so the licenses looked at are those of what is really installed, not of the package that wraps it.

## Decision

1. **The decoder is `@napi-rs/canvas` 1.2.1 (MIT), in the optional service `services/covers`, which has it already** for Forms' covers. It is Skia, the library Chrome draws its canvas with. The page and the service run the same calls from one file ([modules/media/contracts/draw.ts](../../modules/media/contracts/draw.ts)). No new service, no second native library and nothing in the main install.
2. **What it was checked for.** The list of contents the package publishes inside its binaries (`sbom.cdx.json`, read for macOS arm64 and Linux x64) names MIT, Apache-2.0, BSD, ISC, Zlib, libpng, IJG, FTL, ICU and Unicode licenses, and MPL-2.0 for four Rust crates used as published. It holds no libheif, no libde265 and no other HEVC decoder. Nine entries name no license in it, parts of its own build and of Rust tools whose projects are MIT or Apache-2.0.
3. **TIFF is read by `utif2` 4.1.0 (MIT) with `pako` 1.0.11 (MIT and Zlib)**, two packages of plain JavaScript in the same service. A TIFF becomes a PNG once, when its image file is made, and the upload stays as it arrived. One page only: an image file holds one picture, and taking the first of several would drop the rest without a word. A color profile inside a TIFF is not applied. The library passes over what it does not know, so the service lets through only what it was seen to draw right, with files written by libtiff 4.7: strips and tiles, in either order of bytes, without compression or in LZW, Deflate, PackBits, fax (groups 3 and 4) or JPEG with YCbCr; black and white, gray, palette, RGB and CMYK. The rest is refused, among it Zstandard, JPEG 2000, CIELab, a plane for each color, and pieces shorter than their rows; of LZW and fax that cannot be told.
4. **HEIC is read only by a program the operator of a workspace adds.** Its pictures are coded with HEVC. The open decoders, libde265 and FFmpeg's, are under the LGPL, which decision 0019 does not take into what the project ships, and using HEVC may need licenses from its patent pools. So nothing of ours contains, downloads or installs a decoder, and no test uses one. The owner answered on 2026-12-11 that the project is open source, so whoever runs a workspace decides about HEIC: as point 4 of decision 0019 has it, a program a company runs itself is its own choice.
   - One setting of the covers service, `WORKSPACE_PICTURES_HEIC_DECODER`, names the program by its absolute path ([services/covers/README.md](../../services/covers/README.md#heic)). It is off by default, is checked as the service starts, and is out of reach of requests, of the workspace's settings and of people.
   - The program is called one way, with the picture's file and the PNG to write, without a shell, with nothing in its environment, in a private directory that goes with the call, and is ended with all it started at the limits of point 5. Its picture's size is asked of the HEIC's header first. What it writes is then decoded as any picture nobody vouches for, in the process of point 5.
   - With it, a HEIC becomes an image file as a TIFF does: once, as a PNG, with the upload as it arrived. A turn the camera recorded is applied once: libheif's programs write upright pixels, and an orientation they copy beside them is passed over; `sips` leaves the pixels as they are coded, and the orientation it states is applied.
   - Without it the workspace says that it has no reader for HEIC, that an administrator can add one, and that the picture can be saved as JPEG or PNG. The page asks the server each time and refuses nothing by itself.
5. **Every picture is decoded in a process of its own**, with nothing in its environment and only the picture's bytes, after its header has been asked how large it is. What passes a limit ends with its process, and the next picture starts another. The limits are settings of the service ([services/covers/README.md](../../services/covers/README.md#pictures)):

   | Limit | Default | Where the number comes from |
   | --- | --- | --- |
   | Longest side | 16384 pixels | What the editor's canvas holds in every supported browser, so nothing a person can edit is refused here |
   | Pixels | 134 million (16384 by 8192) | The same. Google Docs takes 25 megapixels in a document ([InsertInlineImage](https://developers.google.com/workspace/docs/api/reference/rest/v1/documents/request#InsertInlineImageRequest)) and sharp 268 million ([limitInputPixels](https://sharp.pixelplumbing.com/api-constructor)) |
   | Time of one picture | 120 seconds | ImageMagick's published secure policy ([policy-secure.xml](https://imagemagick.org/source/policy-secure.xml)) |
   | Memory of one picture's process | 2 GiB | The largest picture above is 0.5 GB in memory, and drawing it upright and cut holds up to three at once |
   | Bytes of one source | 100 MB | Twice the largest part a file takes by default, for an organization that raises it |
   | Drawn at once | 2, with 8 more waiting, then `429` with when to come back | Ours: each may hold the memory above |

6. **The work is queued and optional.** `media.image.export` and `media.image.create` are tasks. Without the service `media.image.export` is `not_configured` with the reason, and pictures every browser shows still become image files from their header alone. Small pictures are drawn on a queue of their own, `pictures`, which rests while the service is away.
7. **The address is the covers service's**, `WORKSPACE_COVERS_URL`. Whoever runs covers has pictures after updating it, and no second setting says the same.
8. **The 24 MB limit of a source goes on a workspace server.** The picture is a part of the file there, so what limits it is the organization's largest part, `files.maxPartMegabytes`, 50 MB by default, which is also what Google Docs takes of a picture. A page without a server keeps the picture inside its content, whole with every save, and keeps the 24 MB.

## What was measured

The same pictures and contents drawn by Chrome and by the library on macOS arm64, 2026-12-11, differences in steps of 255. Without an angle PNG, JPEG in all eight orientations, WebP, AVIF and BMP are the same to the pixel, and pictures in Display P3 or gray differ by at most 1. With an angle an edge pixel differs by up to 12, 0.32 in the mean. A JPEG in CMYK differs by up to 37 and 0.44 in the mean, since the two turn its inks into colors differently. Two orientations were read differently and are set right in the service: one in a WebP, which Chrome ignores, and one in a PNG, which Chrome applies. [tests/image-server.spec.ts](../../tests/image-server.spec.ts) keeps comparing the page's download with the service's result.

## Alternatives refused

- **`sharp` with libvips.** The usual choice. Its prebuilt packages (`@img/sharp-libvips-*`) are under the LGPL-3.0-or-later, which decision 0019 does not take, and its resampling is its own, so a rotated result would differ from the page's.
- **`@napi-rs/canvas` in the main install.** 29 to 36 MB of native code for every installation, most of which export no picture from a program, and hostile files decoded beside the workspace's database and keys.
- **`@napi-rs/image`.** Reads TIFF and, through the operating system on macOS and Windows alone, HEIC. 16 to 23 MB, publishes no list of what is inside, and draws nothing: turning and cutting would be written again and differ from the page.
- **Codecs as WebAssembly (jSquash).** Apache-2.0 and small, with no TIFF, no color profiles and no way to draw: the resampler would be ours, and slower.
- **The first Rust engine.** The right place once something costs performance (decision 0006). Today the repository has no toolchain or prebuilt pipeline for one, and the library chosen is that engine, built and published.
- **A service of its own.** The same library in a second image with its own address, health and lock file, for two routes that need nothing the first does not have.
- **libheif or FFmpeg in an image of ours, or downloaded by the service when it is first needed.** The license rule holds for what the project ships in a service too, and a download it starts is shipping by another way. Point 4 leaves the program, and the choice, to whoever runs the service.
- **A command with arguments in the setting, or a template of one.** It would be a small language of its own, with quoting to get wrong where a file's name meets it. Two fixed forms cover libheif's programs, ImageMagick and `sips`, and a script of the operator's covers the rest.
