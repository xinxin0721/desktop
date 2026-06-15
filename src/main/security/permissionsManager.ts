// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {
    BrowserWindow,
    FilesystemPermissionRequest,
    IpcMainInvokeEvent,
    MediaAccessPermissionRequest,
    OpenExternalPermissionRequest,
    PermissionRequest,
    WebContents} from 'electron';
import {
    app,
    dialog,
    ipcMain,
    shell,
    systemPreferences,
} from 'electron';

import CallsWidgetWindow from 'app/callsWidgetWindow';
import MainWindow from 'app/mainWindow/mainWindow';
import WebContentsManager from 'app/views/webContentsManager';
import {
    GET_MEDIA_ACCESS_STATUS,
    OPEN_WINDOWS_CAMERA_PREFERENCES,
    OPEN_WINDOWS_MICROPHONE_PREFERENCES,
    UPDATE_PATHS,
} from 'common/communication';
import Config from 'common/config';
import JsonFileManager from 'common/JsonFileManager';
import {Logger} from 'common/log';
import type {MattermostServer} from 'common/servers/MattermostServer';
import {isTrustedURL, parseURL} from 'common/utils/url';
import {t} from 'common/utils/util';
import {permissionsJson} from 'main/constants';
import {localizeMessage} from 'main/i18nManager';

import type {Permissions} from 'types/permissions';

const log = new Logger('PermissionsManager');

// supported permission types
const supportedPermissionTypes = [
    'media',
    'geolocation',
    'notifications',
    'fullscreen',
    'openExternal',
    'clipboard-sanitized-write',
    'screenShare',
];

// permissions that require a dialog
const authorizablePermissionTypes = [
    'media',
    'geolocation',
    'notifications',
    'openExternal',
    'screenShare',
];

type PermissionsByOrigin = {
    [origin: string]: Permissions;
};

type PermissionRequestHandlerHandlerDetails = PermissionRequest & FilesystemPermissionRequest & MediaAccessPermissionRequest & OpenExternalPermissionRequest;

export class PermissionsManager extends JsonFileManager<PermissionsByOrigin> {
    private inflightPermissionChecks: Map<string, Promise<boolean>>;

    constructor(file: string) {
        super(file);

        this.inflightPermissionChecks = new Map();

        ipcMain.on(OPEN_WINDOWS_CAMERA_PREFERENCES, this.openWindowsCameraPreferences);
        ipcMain.on(OPEN_WINDOWS_MICROPHONE_PREFERENCES, this.openWindowsMicrophonePreferences);
        ipcMain.handle(GET_MEDIA_ACCESS_STATUS, this.handleGetMediaAccessStatus);
    }

    handlePermissionRequest = async (
        webContents: WebContents,
        permission: string,
        callback: (granted: boolean) => void,
        details: PermissionRequestHandlerHandlerDetails,
    ) => {
        callback(await this.doPermissionRequest(
            webContents.id,
            permission,
            details,
        ));
    };

    getForServer = (server: MattermostServer): Permissions | undefined => {
        return this.getValue(server.url.origin);
    };

    setForServer = (server: MattermostServer, permissions: Permissions) => {
        if (permissions.media?.allowed && (process.platform === 'win32' || process.platform === 'darwin')) {
            this.checkMediaAccess('microphone');
            this.checkMediaAccess('camera');
        }

        return this.setValue(server.url.origin, permissions);
    };

    private checkMediaAccess = (mediaType: 'microphone' | 'camera') => {
        if (systemPreferences.getMediaAccessStatus(mediaType) !== 'granted') {
            // For windows, the user needs to enable these manually
            if (process.platform === 'win32') {
                log.warn(`${mediaType} access disabled in Windows settings`);
            }

            systemPreferences.askForMediaAccess(mediaType);
        }
    };

    doPermissionRequest = async (
        webContentsId: number,
        permission: string,
        details: PermissionRequestHandlerHandlerDetails,
    ) => {
        log.debug('doPermissionRequest', {webContentsId, permission});

        if (!supportedPermissionTypes.includes(permission)) {
            return false;
        }

        if (this.isMainWindowRequest(webContentsId)) {
            return true;
        }

        const parsedURL = this.resolveRequestURL(permission, details);
        if (!parsedURL) {
            return false;
        }

        const serverURL = this.resolveServerURL(webContentsId);
        if (!serverURL) {
            return false;
        }

        if (this.isGPOServer(serverURL)) {
            return true;
        }

        const isExtFullscreen = this.isExternalFullscreen(permission, parsedURL, serverURL);

        if (!this.isRequestTrusted(parsedURL, serverURL, permission, isExtFullscreen)) {
            return false;
        }

        if (this.needsAuthorizationPrompt(permission, isExtFullscreen)) {
            return this.resolveAuthorizablePermission(parsedURL, permission, details);
        }

        return true;
    };

    private isMainWindowRequest = (webContentsId: number): boolean => {
        const mainWindow = MainWindow.get();
        return Boolean(mainWindow && webContentsId === mainWindow.webContents.id);
    };

    private resolveRequestURL = (permission: string, details: PermissionRequestHandlerHandlerDetails): URL | undefined => {
        let url = details.requestingUrl;
        if (permission === 'media' && details.securityOrigin) {
            url = details.securityOrigin;
        }
        return parseURL(url);
    };

    private resolveServerURL = (webContentsId: number): URL | undefined => {
        if (CallsWidgetWindow.isCallsWidget(webContentsId)) {
            return CallsWidgetWindow.getViewURL() || undefined;
        }
        const view = WebContentsManager.getViewByWebContentsId(webContentsId);
        if (!view) {
            return undefined;
        }
        return WebContentsManager.getServerURLByViewId(view.id);
    };

    private isGPOServer = (serverURL: URL): boolean => {
        const serverHref = serverURL.href;
        return Boolean(Config.registryData?.servers?.some((s) => parseURL(s.url)?.href === serverHref));
    };

    private isExternalFullscreen = (permission: string, parsedURL: URL, serverURL: URL): boolean => {
        return permission === 'fullscreen' && parsedURL.origin !== serverURL.origin;
    };

    private isRequestTrusted = (parsedURL: URL, serverURL: URL, permission: string, isExtFullscreen: boolean): boolean => {
        return isTrustedURL(parsedURL, serverURL) ||
            (permission === 'media' && parsedURL.origin === serverURL.origin) ||
            isExtFullscreen;
    };

    private needsAuthorizationPrompt = (permission: string, isExtFullscreen: boolean): boolean => {
        return authorizablePermissionTypes.includes(permission) || isExtFullscreen;
    };

    private checkSavedPermission = (origin: string, permission: string): boolean | undefined => {
        const currentPermission = this.json[origin]?.[permission];
        if (currentPermission?.allowed) {
            return true;
        }
        if (currentPermission?.alwaysDeny) {
            return false;
        }
        return undefined;
    };

    private resolveAuthorizablePermission = async (
        parsedURL: URL,
        permission: string,
        details: PermissionRequestHandlerHandlerDetails,
    ): Promise<boolean> => {
        const saved = this.checkSavedPermission(parsedURL.origin, permission);
        if (saved !== undefined) {
            return saved;
        }

        const mainWindow = MainWindow.get();
        if (!mainWindow) {
            return false;
        }

        return this.promptAndSavePermission(mainWindow, parsedURL, permission, details);
    };

    private promptAndSavePermission = (
        mainWindow: BrowserWindow,
        parsedURL: URL,
        permission: string,
        details: PermissionRequestHandlerHandlerDetails,
    ): Promise<boolean> => {
        const permissionKey = `${parsedURL.origin}:${permission}`;
        if (this.inflightPermissionChecks.has(permissionKey)) {
            return this.inflightPermissionChecks.get(permissionKey)!;
        }

        const promise = new Promise<boolean>((resolve) => {
            if (process.env.NODE_ENV === 'test') {
                resolve(false);
                return;
            }

            dialog.showMessageBox(mainWindow, {
                title: localizeMessage('main.permissionsManager.checkPermission.dialog.title', 'Permission Requested'),
                message: localizeMessage(`main.permissionsManager.checkPermission.dialog.message.${permission}`, '{appName} ({url}) is requesting the "{permission}" permission.', {appName: app.name, url: parsedURL.origin, permission, externalURL: details.externalURL}),
                detail: localizeMessage(`main.permissionsManager.checkPermission.dialog.detail.${permission}`, 'Would you like to grant {appName} this permission?', {appName: app.name}),
                type: 'question',
                buttons: [
                    localizeMessage('label.deny', 'Deny'),
                    localizeMessage('label.denyPermanently', 'Deny Permanently'),
                    localizeMessage('label.allow', 'Allow'),
                ],
            }).then(({response}) => {
                this.savePermissionResponse(parsedURL.origin, permission, response);
                this.inflightPermissionChecks.delete(permissionKey);
                resolve(response >= 2);
            });
        });

        this.inflightPermissionChecks.set(permissionKey, promise);
        return promise;
    };

    private savePermissionResponse = (origin: string, permission: string, response: number) => {
        const newPermission = {
            allowed: response === 2,
            alwaysDeny: (response === 1) ? true : undefined,
        };
        this.json[origin] = {
            ...this.json[origin],
            [permission]: newPermission,
        };
        this.writeToFile();
    };

    private openWindowsCameraPreferences = () => shell.openExternal('ms-settings:privacy-webcam');
    private openWindowsMicrophonePreferences = () => shell.openExternal('ms-settings:privacy-microphone');
    private handleGetMediaAccessStatus = (event: IpcMainInvokeEvent, mediaType: 'microphone' | 'camera' | 'screen') => systemPreferences.getMediaAccessStatus(mediaType);
}

t('main.permissionsManager.checkPermission.dialog.message.media');
t('main.permissionsManager.checkPermission.dialog.message.geolocation');
t('main.permissionsManager.checkPermission.dialog.message.notifications');
t('main.permissionsManager.checkPermission.dialog.message.openExternal');
t('main.permissionsManager.checkPermission.dialog.message.screenShare');
t('main.permissionsManager.checkPermission.dialog.detail.media');
t('main.permissionsManager.checkPermission.dialog.detail.geolocation');
t('main.permissionsManager.checkPermission.dialog.detail.notifications');
t('main.permissionsManager.checkPermission.dialog.detail.openExternal');
t('main.permissionsManager.checkPermission.dialog.detail.screenShare');

let permissionsManager = new PermissionsManager(permissionsJson);

ipcMain.on(UPDATE_PATHS, () => {
    ipcMain.removeAllListeners(OPEN_WINDOWS_CAMERA_PREFERENCES);
    ipcMain.removeAllListeners(OPEN_WINDOWS_MICROPHONE_PREFERENCES);
    ipcMain.removeHandler(GET_MEDIA_ACCESS_STATUS);
    permissionsManager = new PermissionsManager(permissionsJson);
});

export default permissionsManager;
