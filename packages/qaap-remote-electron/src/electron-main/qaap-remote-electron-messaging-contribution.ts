// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { WebContents } from '@theia/core/electron-shared/electron';
import { inject, injectable } from '@theia/core/shared/inversify';
import { Channel, ChannelMultiplexer } from '@theia/core/lib/common/message-rpc/channel';
import { RpcConnectionHandler } from '@theia/core/lib/common/messaging/proxy-factory';
import { ElectronMainWindowService, electronMainWindowServicePath } from '@theia/core/lib/electron-common/electron-main-window-service';
import { ElectronMessagingContribution, ElectronWebContentChannel } from '@theia/core/lib/electron-main/messaging/electron-messaging-contribution';
import { QaapRemoteWindowIpcPolicy } from './qaap-remote-window-ipc-policy';
import { QaapRemoteWindowMainService } from './qaap-remote-window-main-service';
import { QaapRemoteWindowSystemOpener } from './qaap-remote-window-system-opener';

/**
 * Theia routes every service path a window opens over the IPC connection (`/services/electron-window`, Qaap's native browser, any service
 * another extension adds) to a handler in the main process without asking who the window is. This asks: the desktop's own window is routed
 * as before, and a window of an SSH server (see {@link QaapRemoteWindowIpcPolicy}) gets exactly one service, a restricted
 * `/services/electron-window` ({@link QaapRemoteWindowMainService}). Every other path closes its channel before a handler runs.
 *
 * Not available to an SSH window, and why: Qaap's native browser (`/services/qaap-native-browser`) attaches web views to a window picked by
 * the id the caller sends, so it could lay a page over the desktop's own windows; and no other service the main process has is something the
 * window of a server needs.
 *
 * The window is classified each time a channel is opened, from the URL its page has then.
 */
@injectable()
export class QaapElectronMessagingContribution extends ElectronMessagingContribution {

    @inject(QaapRemoteWindowIpcPolicy)
    protected readonly windowPolicy: QaapRemoteWindowIpcPolicy;

    @inject(ElectronMainWindowService)
    protected readonly mainWindowService: ElectronMainWindowService;

    @inject(QaapRemoteWindowSystemOpener)
    protected readonly systemOpener: QaapRemoteWindowSystemOpener;

    /** Upstream's `createWindowChannel` with the routing of a channel split by the kind of window; the rest is the same. */
    protected override createWindowChannel(sender: WebContents): ElectronWebContentChannel {
        const mainChannel = new ElectronWebContentChannel(sender);

        const multiplexer = new ChannelMultiplexer(mainChannel);
        multiplexer.onDidOpenChannel(openEvent => {
            const { channel, id } = openEvent;
            const routed = this.windowPolicy.isLocalWebContents(sender)
                ? this.channelHandlers.route(id, channel)
                : this.routeRemoteWindow(sender, id, channel);
            if (routed) {
                console.debug(`Opening channel for service path '${id}'.`);
                channel.onClose(() => console.debug(`Closing channel on service path '${id}'.`));
            }
        });
        sender.once('did-navigate', () => this.deleteChannel(sender.id, 'Window was refreshed'));
        sender.once('destroyed', () => this.deleteChannel(sender.id, 'Window was closed'));
        this.openChannels.set(sender.id, mainChannel);
        return mainChannel;
    }

    /** The channel of a window of an SSH server: the restricted window service, or nothing (the channel is closed, so the window's proxy ends). */
    protected routeRemoteWindow(sender: WebContents, path: string, channel: Channel): string | false {
        if (path === electronMainWindowServicePath) {
            new RpcConnectionHandler(path, () => new QaapRemoteWindowMainService(
                sender, this.mainWindowService, this.systemOpener, value => this.windowPolicy.describe(value)
            )).onConnection(channel);
            return path;
        }
        console.warn(`[qaap-remote] Refused service path ${this.windowPolicy.describe(path)} to a window of an SSH server (not in the allowed list).`);
        channel.close();
        return false;
    }
}
