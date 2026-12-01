import { IsInt, IsNotEmpty, IsString, MaxLength, Min } from 'class-validator';

export class InitiateUploadDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  title: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  file_name: string;

  @IsInt()
  @Min(1)
  file_size: number;

  /**
   * The content type whitelist is enforced by the service (domain error
   * UNSUPPORTED_MEDIA_TYPE, 415) rather than by the DTO — the catalog
   * contract distinguishes malformed payloads (400) from unsupported
   * media types (415).
   */
  @IsString()
  @IsNotEmpty()
  content_type: string;
}
