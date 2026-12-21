import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { ExecOpts, ExecResult } from '@detox-remote/server';

/**
 * Simulator.app attaches or detaches the host keyboard of the device it
 * shows through CoreSimulator's `-[SimDevice
 * setHardwareKeyboardEnabled:keyboardType:error:]`. A device that no
 * Simulator.app window shows (a headless boot) keeps the keyboard attached,
 * so a focused text field shows no soft keyboard. This helper makes the same
 * call for one device of the default device set, with no window.
 *
 * Usage: `hardware-keyboard <udid> <1|0>` — `1` attaches, `0` detaches.
 * The method signature is `B32@0:8B16C20^@24`: BOOL, BOOL, unsigned char,
 * NSError**.
 */
export const HARDWARE_KEYBOARD_SOURCE = String.raw`#include <dlfcn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#import <Foundation/Foundation.h>
#import <objc/message.h>

static NSString *developerDir(void) {
  const char *env = getenv("DEVELOPER_DIR");
  if (env != NULL && env[0] != '\0') return @(env);
  NSTask *task = [NSTask new];
  task.executableURL = [NSURL fileURLWithPath:@"/usr/bin/xcode-select"];
  task.arguments = @[ @"-p" ];
  NSPipe *pipe = [NSPipe pipe];
  task.standardOutput = pipe;
  if (![task launchAndReturnError:nil]) return nil;
  NSData *data = [pipe.fileHandleForReading readDataToEndOfFile];
  [task waitUntilExit];
  NSString *text = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
  return [text stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
}

int main(int argc, char **argv) {
  @autoreleasepool {
    if (argc != 3 || (strcmp(argv[2], "1") != 0 && strcmp(argv[2], "0") != 0)) {
      fprintf(stderr, "usage: hardware-keyboard <udid> <1|0>\n");
      return 2;
    }
    if (dlopen("/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator", RTLD_NOW) == NULL) {
      fprintf(stderr, "cannot load CoreSimulator: %s\n", dlerror());
      return 3;
    }
    NSString *dir = developerDir();
    if (dir.length == 0) {
      fprintf(stderr, "no developer directory: set DEVELOPER_DIR or run xcode-select\n");
      return 3;
    }
    NSError *error = nil;
    Class contextClass = NSClassFromString(@"SimServiceContext");
    SEL contextSelector = NSSelectorFromString(@"sharedServiceContextForDeveloperDir:error:");
    if (![contextClass respondsToSelector:contextSelector]) {
      fprintf(stderr, "this CoreSimulator has no SimServiceContext\n");
      return 3;
    }
    id context = ((id (*)(id, SEL, id, NSError **))objc_msgSend)(contextClass, contextSelector, dir, &error);
    if (context == nil) {
      fprintf(stderr, "no CoreSimulator service context: %s\n", error.description.UTF8String);
      return 3;
    }
    id deviceSet = ((id (*)(id, SEL, NSError **))objc_msgSend)(
        context, NSSelectorFromString(@"defaultDeviceSetWithError:"), &error);
    if (deviceSet == nil) {
      fprintf(stderr, "no default device set: %s\n", error.description.UTF8String);
      return 3;
    }
    NSString *udid = @(argv[1]).uppercaseString;
    id device = nil;
    for (id candidate in [deviceSet valueForKey:@"devices"]) {
      if ([[[candidate valueForKey:@"UDID"] UUIDString] isEqualToString:udid]) {
        device = candidate;
        break;
      }
    }
    if (device == nil) {
      fprintf(stderr, "no simulator %s in the default device set\n", argv[1]);
      return 4;
    }
    SEL keyboardSelector = NSSelectorFromString(@"setHardwareKeyboardEnabled:keyboardType:error:");
    if (![device respondsToSelector:keyboardSelector]) {
      fprintf(stderr, "this CoreSimulator has no setHardwareKeyboardEnabled:keyboardType:error:\n");
      return 3;
    }
    BOOL connected = argv[2][0] == '1';
    BOOL ok = ((BOOL (*)(id, SEL, BOOL, unsigned char, NSError **))objc_msgSend)(
        device, keyboardSelector, connected, (unsigned char)0, &error);
    if (!ok) {
      fprintf(stderr, "setHardwareKeyboardEnabled failed: %s\n", error.description.UTF8String);
      return 1;
    }
    return 0;
  }
}
`;

/** One compile on a cold machine; generous, since it runs once per server process. */
export const HARDWARE_KEYBOARD_BUILD_TIMEOUT_MS = 120_000;

/**
 * Compiles {@link HARDWARE_KEYBOARD_SOURCE} into a fresh private directory
 * (`mkdtemp`, mode 0700) and resolves to the binary's path. It loads
 * CoreSimulator at run time, so one build serves every Xcode on the host.
 */
export async function buildHardwareKeyboardHelper(
  exec: (opts: ExecOpts) => Promise<ExecResult>,
): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'detox-hardware-keyboard-'));
  const source = path.join(dir, 'hardware-keyboard.m');
  const binary = path.join(dir, 'hardware-keyboard');
  await writeFile(source, HARDWARE_KEYBOARD_SOURCE, { mode: 0o600 });
  await exec({
    file: '/usr/bin/xcrun',
    args: ['clang', '-fobjc-arc', '-framework', 'Foundation', '-o', binary, source],
    retries: 0,
    timeout: HARDWARE_KEYBOARD_BUILD_TIMEOUT_MS,
  });
  return binary;
}
