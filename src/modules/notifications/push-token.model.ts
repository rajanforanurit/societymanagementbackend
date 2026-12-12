import { model } from 'mongoose';
import { defineModel, makeSchema, ref, refReq } from '../../common/models/makeSchema';

/**
 * IOS_VOIP: the iOS app's PushKit token. It only ever receives incoming-call VoIP pushes
 * (which ring through CallKit even when the app is closed), never normal notifications.
 */
export const PushPlatforms = ['ANDROID', 'IOS', 'IOS_VOIP'] as const;
export type PushPlatform = (typeof PushPlatforms)[number];

/** The app a token was registered from (each app is its own Firebase project). */
export const PushApps = ['RESIDENT', 'GUARD', 'ADMIN'] as const;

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
      /**
       * Firebase project that issued this FCM token (the app sends it; otherwise the backend
       * learns it from the first successful send). The three apps are three projects.
       */
      fcmProjectId: String,
      /** App the token was registered from: RESIDENT | GUARD | ADMIN. */
      app: { type: String, enum: PushApps },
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
