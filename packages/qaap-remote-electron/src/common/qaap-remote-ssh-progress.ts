// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * The stages of preparing a server, in the order they happen. The backend only names the stage; the dialog turns it
 * into localized text, so no free text crosses the RPC.
 */
export type QaapRemoteSshProgressStep =
    /** Reaching the server and signing in. */
    | 'connecting'
    /** Detecting the server's system. */
    | 'identifying'
    /** Downloading Node.js locally and uploading it (only when the server has none). */
    | 'node'
    /** Building the archive of the application (nothing is sent yet). */
    | 'packaging'
    /** Uploading the application archive. */
    | 'uploading'
    /** Starting the backend on the server. */
    | 'starting';

/** One progress report of the connection; `percent` and the byte counts are present while a file is being uploaded. */
export interface QaapRemoteSshProgress {
    readonly step: QaapRemoteSshProgressStep;
    /** 0 to 100, whole numbers. Without it the step has no measurable progress. */
    readonly percent?: number;
    readonly transferredBytes?: number;
    readonly totalBytes?: number;
}

/** What Theia's `RemoteSetupService` reports through `RemoteStatusReport`, and the stage each message starts. */
const STEP_BY_MESSAGE: ReadonlyArray<readonly [RegExp, QaapRemoteSshProgressStep]> = [
    [/^Connecting to remote system/i, 'connecting'],
    [/^Identifying remote system/i, 'identifying'],
    [/Node\.js on remote/i, 'node'],
    [/^Installing application on remote/i, 'packaging'],
    [/^Starting application on remote/i, 'starting']
];

/** The stage a status message of Theia's remote setup starts, or `undefined` for a message this version does not know. */
export function qaapSshProgressStepFromMessage(message: string): QaapRemoteSshProgressStep | undefined {
    return STEP_BY_MESSAGE.find(([pattern]) => pattern.test(message.trim()))?.[1];
}

/**
 * Which stage uploading `remotePath` belongs to: the application archive is `<app>.tar`, while Node.js comes as
 * `.tar.xz`, `.tar.gz` or `.zip`.
 */
export function qaapSshUploadStep(remotePath: string): 'node' | 'uploading' {
    return /\.tar$/i.test(remotePath) ? 'uploading' : 'node';
}
