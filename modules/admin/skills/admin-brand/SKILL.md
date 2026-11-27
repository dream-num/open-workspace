---
name: admin-brand
description: Giving the workspace an organization's brand - its name, logo and small mark, its color with the contrast it must keep, its font and corner shape, the links it adds to the apps launcher, and the limits on brand images. For an administrator's agent; read it before changing a workspace.brand setting or the brand's images.
metadata:
  version: "{{version}}"
  audience: administrators
---

# The organization's brand

Open Workspace {{version}}. Use this when an organization wants the workspace to look like its own: its name and logo in every header, its color as the interface's primary color, its own links in the apps launcher. The brand is the organization's settings, set together in Admin › Account › Brand; images are kept by the workspace and served from its own address, never fetched from elsewhere. Everyone in the organization reads the brand in effect with `capability:admin.brand.get`.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:admin.brand.settings.get`: the brand in effect and, for each part, its value, where it comes from, what the organization keeps of its own and the version a change names, with the limits images, links and the name are held to.
- `capability:admin.brand.color.check` with a color measures it without keeping anything: its contrast as text on its own light tint and under white text, whether both reach 4.5 to 1 (WCAG 2.2), the ramp it gives, and the nearest shade that can be read when it cannot.
- Ask the administrator for the name, the color as `#rrggbb` and the images: you do not know a company's colors or logo, and you never take them from its website on your own.

## Steps

1. **Name, color, font, shape and links**, together, all or none: `capability:admin.brand.update` with `changes`, each part with its `value` and the `expectedVersion` read (0 where the organization kept nothing of its own):
   - `name` (`setting:workspace.brand.name`): at most 200 characters, shown beside the logo and in its place where there is none.
   - `color` (`setting:workspace.brand.color`): becomes the interface's primary color, with lighter and darker steps worked out from it. Check it first: a color text cannot be read in, or on, is refused with the contrast measured and the nearest readable shade, which you offer the administrator instead.
   - `font` (`setting:workspace.brand.font`): `default` (the interface's own), `system` (the person's device's) or `serif`. Fonts are never fetched from another site.
   - `shape` (`setting:workspace.brand.shape`): `default`, `soft` or `square` corners; pictures of people stay round.
   - `navigation` (`setting:workspace.brand.navigation`): the links added to the apps launcher, in order, each `Label|address`, the address a page of the workspace (`#/…`) or `https`; at most 12.
2. **The logo and the mark**: `capability:admin.brand.image.set` with `slot` `logo` (every header) or `mark` (small, about as wide as high, where the logo does not fit), the image's bytes in base64, the `expectedVersion` and `expectedWorkspace`, the organization's id. PNG, JPEG, GIF or WebP, told by its bytes; SVG is refused. They are kept as `setting:workspace.brand.logo` and `setting:workspace.brand.mark`, which no deployment sets from its environment. The administrator gives you the file; take it as given and change nothing in it.
3. **The limits on images**: `setting:workspace.brand.imageKilobytes` (10 KB, Microsoft 365's size for an organization's logo), `setting:workspace.brand.imageWidth` (320 pixels) and `setting:workspace.brand.imageHeight` (132 pixels, the size Google Workspace shows a custom logo at), changed with `capability:admin.setting.change`. An image beyond them is refused.

## Outside the workspace

The logo, the mark and the color come from whoever owns the company's brand. Nothing is set up anywhere else.

## Verify

- `capability:admin.brand.get`: the brand as everyone in the organization now sees it, its images at the workspace's own address and the color's ramp.
- Ask the administrator to look at a page, in the light and the dark theme. You cannot see it.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| The color is refused with its contrast | Text cannot be read in it or on it: offer the nearest readable shade the answer gives |
| An image is refused | SVG, another type, or beyond the size, width or height limits: ask for a smaller PNG, JPEG, GIF or WebP |
| A link is refused | Not a page of the workspace or an `https` address, more than 12, or not written as its label, a bar and its address |
| `conflict` | Someone changed that part since it was read: read again. An update is all or none, so nothing was changed |
| `forbidden` | The caller is not an owner or administrator of the organization |

## Undo

- A part given no `value` in `capability:admin.brand.update` gives up the organization's own and inherits again: the interface's own look where nobody set one. The logo or the mark is removed the same way.
- `capability:admin.setting.history` has each brand setting's value before.
