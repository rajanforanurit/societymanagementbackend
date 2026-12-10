import { model } from 'mongoose';
import { defineModel, makeSchema, ref, refReq } from '../../common/models/makeSchema';

/**
 * IOS_VOIP: the iOS app's PushKit token. It only ever receives incoming-call VoIP pushes
 * (which ring through CallKit even when the app is closed), never normal notifications.
 */
export const PushPlatforms = ['ANDROID', 'IOS', 'IOS_VOIP'] as const;
export type PushPlatform = (typeof PushPlatforms)[number];

export const PushToken = defineModel(
  'PushToken',
  makeSchema(
    {
      userId: refReq('User'),
      token: { type: String, required: true, unique: true },
      platform: { type: String, enum: PushPlatforms, required: true },
      deviceId: String,
      deviceName: String,
      appVersion: String,
      lastSeenAt: Date,
    },
    {
      tenant: false,
      softDelete: false,
      audited: false,
      indexes: [[{ userId: 1 }]],
    },
  ),
);
