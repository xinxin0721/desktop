// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {ViewType} from 'common/views/MattermostView';

export function formatViewTitle(
    title: {channelName?: string; teamName?: string; serverName: string},
    titleTemplate: string | undefined,
    isDuplicateChannel: boolean,
    viewType: ViewType,
): string {
    const {channelName, teamName, serverName} = title;

    if (titleTemplate) {
        return titleTemplate.
            replace('{channelName}', channelName ?? '').
            replace('{teamName}', teamName ?? '').
            replace('{serverName}', serverName ?? '');
    }

    let result = '';
    if (channelName) {
        if (isDuplicateChannel && teamName) {
            result = `${channelName} - ${teamName}`;
        } else {
            result = channelName;
        }
    } else {
        result = teamName ?? serverName;
    }

    if (viewType === ViewType.WINDOW) {
        result = `${serverName} - ${result}`;
    }

    return result;
}
