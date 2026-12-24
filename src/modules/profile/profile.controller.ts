import { Controller, Put, Delete, Param, Body } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiParam, ApiBody } from '@nestjs/swagger';
import { ProfileAckResponseDto } from './dto/profile-response.dto';
import { ProfileService } from './profile.service';
import { SetProfileNameDto, SetProfileStatusDto, SetProfilePictureDto } from './dto/profile.dto';
import { Capability, RequireRole } from '../auth/decorators/auth.decorators';
import { ApiKeyCapability } from '../auth/api-key-permissions';
import { ApiKeyRole } from '../auth/entities/api-key.entity';
import {
  ENGINE_NOT_READY_409,
  MEDIA_TOO_LARGE_413,
  MEDIA_URL_PROXY_503,
} from '../../common/openapi/engine-status-responses';

@ApiTags('profile')
@Controller('sessions/:sessionId/profile')
export class ProfileController {
  constructor(private readonly profileService: ProfileService) {}

  @Capability(ApiKeyCapability.PROFILE_WRITE)
  @Put('name')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Set the account display name' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiBody({ type: SetProfileNameDto })
  @ApiResponse({ status: 200, description: 'Profile name updated', type: ProfileAckResponseDto })
  @ApiResponse({ status: 400, description: 'Session is not started' })
  @ApiResponse({
    status: 403,
    description:
      'The whatsapp-web.js engine refused the name change. The Baileys engine has no acceptance ' +
      'signal and answers 200 for a rename WhatsApp declined.',
  })
  @ApiResponse({
    status: 501,
    description:
      'On whatsapp-web.js, answered when the WhatsApp Web build the session runs has no function to change the name ' +
      'with. Nothing was asked of WhatsApp.',
  })
  @ApiResponse({
    status: 503,
    description:
      'WhatsApp did not answer within the request budget, or the whatsapp-web.js page died mid-request. The change ' +
      'may or may not have been applied — ' +
      'the gateway stopped waiting for a confirmation that never came. On whatsapp-web.js, also when the ' +
      "page's profile bundle fails to load or stays pending for ten seconds: nothing was asked of WhatsApp, so " +
      'retry after a pause.',
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  async setName(@Param('sessionId') sessionId: string, @Body() dto: SetProfileNameDto) {
    await this.profileService.setProfileName(sessionId, dto.name);
    return { success: true, message: 'Profile name updated' };
  }

  @Capability(ApiKeyCapability.PROFILE_WRITE)
  @Put('status')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Set the account about/status text' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiBody({ type: SetProfileStatusDto })
  @ApiResponse({ status: 200, description: 'Profile status updated', type: ProfileAckResponseDto })
  @ApiResponse({ status: 400, description: 'Session is not started' })
  @ApiResponse({ status: 403, description: 'On Baileys, WhatsApp refused the new text.' })
  @ApiResponse({
    status: 501,
    description:
      'On whatsapp-web.js, answered when the WhatsApp Web build the session runs no longer has the call the library ' +
      'uses to set the About text. Nothing was asked of WhatsApp.',
  })
  @ApiResponse({
    status: 503,
    description:
      'WhatsApp did not answer within the request budget. The change may or may not have been applied — ' +
      'the gateway stopped waiting for a confirmation that never came.',
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  async setStatus(@Param('sessionId') sessionId: string, @Body() dto: SetProfileStatusDto) {
    await this.profileService.setProfileStatus(sessionId, dto.status);
    return { success: true, message: 'Profile status updated' };
  }

  @Capability(ApiKeyCapability.PROFILE_WRITE)
  @Put('picture')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Set the account profile picture (URL or base64 image)' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiBody({
    type: SetProfilePictureDto,
    examples: { fromUrl: { summary: 'Fetch the image from a URL', value: { url: 'https://example.com/avatar.jpg' } } },
  })
  @ApiResponse({ status: 200, description: 'Profile picture updated', type: ProfileAckResponseDto })
  @ApiResponse({
    status: 400,
    description:
      'Neither url nor base64 provided, base64 without mimetype, session is not started, the url ' +
      'answers non-2xx, times out or cannot be reached, or the image cannot be read (Baileys refuses an SVG)',
  })
  @ApiResponse({
    status: 403,
    description: 'WhatsApp refused the picture change.',
  })
  @ApiResponse({ status: 413, description: MEDIA_TOO_LARGE_413 })
  @ApiResponse({
    status: 501,
    description:
      'On whatsapp-web.js, answered when the WhatsApp Web build the session runs has no job to send the picture with. ' +
      'Nothing was asked of WhatsApp: the picture is unchanged.',
  })
  @ApiResponse({
    status: 503,
    description:
      'WhatsApp did not answer within the request budget. The change may or may not have been applied — ' +
      'the gateway stopped waiting for a confirmation that never came. On whatsapp-web.js, also when WhatsApp answers ' +
      'the change with a rate limit, a timeout or a server error (408, 423, 429 or 5xx): nothing was changed, so retry after a ' +
      'pause. ' +
      MEDIA_URL_PROXY_503,
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  async setPicture(@Param('sessionId') sessionId: string, @Body() dto: SetProfilePictureDto) {
    await this.profileService.setProfilePicture(sessionId, dto);
    return { success: true, message: 'Profile picture updated' };
  }

  @Capability(ApiKeyCapability.PROFILE_WRITE)
  @Delete('picture')
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: "Remove the account's profile picture" })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiResponse({ status: 200, description: 'Profile picture removed', type: ProfileAckResponseDto })
  @ApiResponse({ status: 400, description: 'Session is not started' })
  @ApiResponse({
    status: 403,
    description: 'WhatsApp refused the picture removal.',
  })
  @ApiResponse({
    status: 503,
    description:
      'WhatsApp did not answer within the request budget. The change may or may not have been applied — ' +
      'the gateway stopped waiting for a confirmation that never came. On whatsapp-web.js, also when WhatsApp answers ' +
      'the removal with a rate limit, a timeout or a server error (408, 423, 429 or 5xx): nothing was removed, so retry ' +
      'after a pause.',
  })
  @ApiResponse({ status: 409, description: ENGINE_NOT_READY_409 })
  @ApiResponse({
    status: 501,
    description:
      'On whatsapp-web.js, answered when the WhatsApp Web build the session runs has no job to remove the picture with. ' +
      'Nothing was asked of WhatsApp: the picture is unchanged.',
  })
  async deletePicture(@Param('sessionId') sessionId: string) {
    await this.profileService.deleteProfilePicture(sessionId);
    return { success: true, message: 'Profile picture removed' };
  }
}
