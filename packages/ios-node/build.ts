// Puts what the WeaveNode package for iOS carries where its Package.swift looks for it:
//
//   Sources/WeaveNode/Resources/worklet.ios.bundle   the node (apps/mobile/worklet/own.ts), packed for Bare
//   Sources/WeaveNode/Resources/host/                what runs the node's WebAssembly components in a web view
//                                                    (ComponentHost.swift): Weave Web's Worker for them, its
//                                                    transpiler, and Weave's own services, transpiled; and Weave
//                                                    avatar's renderer (AvatarRenderer.swift)
//   Frameworks/BareKit.xcframework                   the Bare runtime
//   Frameworks/addons/*.xcframework                  the node's native addons (its UDP, its libsodium)
//
// All of it is built by the phone app's own build (apps/mobile/build.ts --own), which this runs first: one worker,
// one way to pack it. None of it is in the repository.
//
//   node packages/ios-node/build.ts

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const here = import.meta.dirname;
const mobile = join(here, '..', '..', 'apps', 'mobile');

execFileSync(process.execPath, ['build.ts', '--own'], { cwd: mobile, stdio: 'inherit' });

const put = (from: string, to: string): void => {
  if (!existsSync(from)) throw new Error(`the phone app's build left no ${from}`);
  rmSync(to, { recursive: true, force: true });
  cpSync(from, to, { recursive: true });
};
mkdirSync(join(here, 'Sources', 'WeaveNode', 'Resources'), { recursive: true });
mkdirSync(join(here, 'Frameworks'), { recursive: true });
put(join(mobile, 'dist', 'web', 'worklet.ios.bundle'), join(here, 'Sources', 'WeaveNode', 'Resources', 'worklet.ios.bundle'));
const host = join(here, 'Sources', 'WeaveNode', 'Resources', 'host');
rmSync(host, { recursive: true, force: true });
mkdirSync(host, { recursive: true });
for (const name of ['service.js', 'lens-transpile.js', 'js-component-bindgen-component.core.wasm', 'js-component-bindgen-component.core2.wasm', 'services', 'avatar3d']) put(join(mobile, 'dist', 'web', name), join(host, name));
put(join(mobile, 'plugin', 'ios', 'BareKit.xcframework'), join(here, 'Frameworks', 'BareKit.xcframework'));
put(join(mobile, 'plugin', 'ios', 'addons'), join(here, 'Frameworks', 'addons'));
console.log('WeaveNode for iOS: the node, Bare, its addons and the host of its components are in place');
