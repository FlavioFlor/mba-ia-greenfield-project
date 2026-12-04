import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Redirect,
  Res,
  StreamableFile,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { ApiErrorEnvelope } from '../common/openapi/api-error-envelope.dto';
import type { JwtPayload } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Public } from '../auth/decorators/public.decorator';
import { VideosService } from './videos.service';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import { InitiateUploadDto } from './dto/initiate-upload.dto';
import { PresignUploadPartsDto } from './dto/presign-upload-parts.dto';
import { VIDEO_PART_SIZE } from './videos.constants';

/**
 * Streaming drives several range requests per playback, so the controller
 * overrides the inherited auth-scoped throttle (10/min per IP) with a
 * video-appropriate limit.
 */
@Throttle({ default: { limit: 60, ttl: 60000 } })
@ApiTags('videos')
@ApiBearerAuth('access-token')
@Controller('videos')
export class VideosController {
  constructor(private readonly videosService: VideosService) {}

  @Post()
  @ApiOperation({
    summary: 'Start a video upload',
    description:
      'Pre-registers the video as a draft owned by the authenticated user channel and opens a multipart upload session in object storage. File bytes never pass through the API — parts are uploaded directly to storage via presigned URLs.',
  })
  @ApiResponse({
    status: 201,
    description: 'Draft video created with an active multipart session',
    schema: {
      properties: {
        id: { type: 'string', format: 'uuid' },
        url_id: { type: 'string' },
        title: { type: 'string' },
        status: { type: 'string', example: 'draft' },
        file_name: { type: 'string' },
        file_size: { type: 'number' },
        content_type: { type: 'string' },
        upload_id: { type: 'string' },
        part_size: { type: 'number', example: 16777216 },
        parts_count: { type: 'number' },
        created_at: { type: 'string', format: 'date-time' },
        updated_at: { type: 'string', format: 'date-time' },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 413,
    description: 'File exceeds the 10GB limit',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 415,
    description: 'Unsupported video content type',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async initiateUpload(
    @CurrentUser() user: JwtPayload,
    @Body() dto: InitiateUploadDto,
  ) {
    const video = await this.videosService.initiateUpload(user.sub, dto);
    return {
      id: video.id,
      url_id: video.url_id,
      title: video.title,
      status: video.status,
      file_name: video.file_name,
      file_size: video.file_size,
      content_type: video.content_type,
      upload_id: video.upload_id,
      part_size: VIDEO_PART_SIZE,
      parts_count: this.videosService.getPartsCount(video.file_size),
      created_at: video.created_at,
      updated_at: video.updated_at,
    };
  }

  @Post(':id/upload/parts')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Presign part upload URLs',
    description:
      'Returns presigned PUT URLs for the requested part numbers so the client uploads parts directly to object storage. Only valid while the video is a draft with an open multipart session.',
  })
  @ApiResponse({
    status: 200,
    description: 'Presigned part URLs',
    schema: {
      properties: {
        upload_id: { type: 'string' },
        part_size: { type: 'number', example: 16777216 },
        urls: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              part_number: { type: 'number' },
              url: { type: 'string' },
            },
          },
        },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found (unknown id or not owned by the caller)',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not in draft state',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async presignUploadParts(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PresignUploadPartsDto,
  ) {
    return this.videosService.presignUploadParts(user.sub, id, dto);
  }

  @Post(':id/upload/complete')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Complete a video upload',
    description:
      'Finalizes the multipart upload in storage, moves the video to `processing`, and enqueues the processing job. The client provides the part numbers with the ETags returned by the part uploads.',
  })
  @ApiResponse({
    status: 202,
    description: 'Upload completed — processing queued',
    schema: {
      properties: {
        id: { type: 'string', format: 'uuid' },
        url_id: { type: 'string' },
        status: { type: 'string', example: 'processing' },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found (unknown id or not owned by the caller)',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description:
      'Video is not in draft state, or storage rejected the completion',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 503,
    description: 'Processing queue unavailable — retry completion',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async completeUpload(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CompleteUploadDto,
  ) {
    return this.videosService.completeUpload(user.sub, id, dto);
  }

  @Public()
  @Get(':urlId/stream')
  @ApiOperation({
    summary: 'Stream a video',
    description:
      'Streams a ready video with HTTP range support: 206 Partial Content with an exact Content-Range when a Range header is present, 200 with the full object otherwise. Anonymous access.',
  })
  @ApiResponse({
    status: 200,
    description: 'Full video stream (no Range header)',
  })
  @ApiResponse({
    status: 206,
    description: 'Requested byte range (Content-Range/Accept-Ranges headers)',
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found (unknown url_id or not ready)',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 416,
    description: 'Malformed or unsatisfiable range',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async stream(
    @Param('urlId') urlId: string,
    @Headers('range') range: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const info = await this.videosService.getVideoStream(urlId, range);
    res.status(info.statusCode);
    res.setHeader('Accept-Ranges', 'bytes');
    if (info.contentRange) {
      res.setHeader('Content-Range', info.contentRange);
    }
    res.setHeader('Content-Length', info.contentLength);
    return new StreamableFile(info.stream, { type: info.contentType });
  }

  @Public()
  @Get(':urlId/download')
  @Redirect(undefined, HttpStatus.FOUND)
  @ApiOperation({
    summary: 'Download a video',
    description:
      'Redirects (302) to a short-lived presigned URL on object storage that serves the video as an attachment. Anonymous access; the bytes never pass through the API.',
  })
  @ApiResponse({
    status: 302,
    description: 'Redirect to the presigned download URL',
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found (unknown url_id or not ready)',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async download(@Param('urlId') urlId: string): Promise<{ url: string }> {
    const url = await this.videosService.getDownloadUrl(urlId);
    return { url };
  }

  @Public()
  @Get(':urlId/thumbnail')
  @ApiOperation({
    summary: 'Get the video thumbnail',
    description:
      'Streams the automatically generated JPEG thumbnail of a ready video. Anonymous access.',
  })
  @ApiResponse({ status: 200, description: 'Thumbnail JPEG' })
  @ApiResponse({
    status: 404,
    description: 'Video not found (unknown url_id, not ready, or no thumbnail)',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async thumbnail(
    @Param('urlId') urlId: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const info = await this.videosService.getThumbnailStream(urlId);
    res.setHeader('Content-Length', info.contentLength);
    return new StreamableFile(info.stream, { type: info.contentType });
  }

  @Get(':id')
  @ApiOperation({
    summary: 'Get video status',
    description:
      "Returns the owner's view of a video (status, duration, metadata, processing error) — used to poll upload/processing progress.",
  })
  @ApiResponse({
    status: 200,
    description: 'Video details',
    schema: {
      properties: {
        id: { type: 'string', format: 'uuid' },
        url_id: { type: 'string' },
        title: { type: 'string' },
        status: {
          type: 'string',
          enum: ['draft', 'processing', 'ready', 'error'],
        },
        file_name: { type: 'string' },
        file_size: { type: 'number' },
        content_type: { type: 'string' },
        duration_seconds: { type: 'number', nullable: true },
        metadata: { type: 'object', nullable: true },
        error_message: { type: 'string', nullable: true },
        created_at: { type: 'string', format: 'date-time' },
        updated_at: { type: 'string', format: 'date-time' },
      },
    },
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found (unknown id or not owned by the caller)',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async getVideo(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    const video = await this.videosService.getOwnedVideo(user.sub, id);
    return {
      id: video.id,
      url_id: video.url_id,
      title: video.title,
      status: video.status,
      file_name: video.file_name,
      file_size: video.file_size,
      content_type: video.content_type,
      duration_seconds: video.duration_seconds,
      metadata: video.metadata,
      error_message: video.error_message,
      created_at: video.created_at,
      updated_at: video.updated_at,
    };
  }
}
