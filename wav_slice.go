package main

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
)

const wavHeaderSize = 44

type pcmWavInfo struct {
	AudioFormat   uint16
	NumChannels   uint16
	SampleRate    uint32
	ByteRate      uint32
	BlockAlign    uint16
	BitsPerSample uint16
	DataOffset    int64
	DataSize      int64
}

// parsePCMWavHeader parses a standard RIFF/WAVE file header to locate the PCM format
// metadata and the data chunk byte range. Non-RIFF (e.g., RF64) or compressed WAV files
// return an error so callers can fall back to FFmpeg.
func parsePCMWavHeader(r io.ReadSeeker, fileSize int64) (*pcmWavInfo, error) {
	if fileSize < wavHeaderSize {
		return nil, errors.New("file too small to be a WAV file")
	}

	if _, err := r.Seek(0, io.SeekStart); err != nil {
		return nil, fmt.Errorf("seek start: %w", err)
	}

	var riff [12]byte
	if _, err := io.ReadFull(r, riff[:]); err != nil {
		return nil, fmt.Errorf("read RIFF header: %w", err)
	}
	if string(riff[0:4]) != "RIFF" || string(riff[8:12]) != "WAVE" {
		return nil, errors.New("not a standard RIFF/WAVE file")
	}

	var info pcmWavInfo
	var hasFmt, hasData bool
	offset := int64(12)

	for offset+8 <= fileSize {
		var chunkHdr [8]byte
		if _, err := io.ReadFull(r, chunkHdr[:]); err != nil {
			if err == io.EOF {
				break
			}
			return nil, fmt.Errorf("read chunk header: %w", err)
		}
		offset += 8
		chunkID := string(chunkHdr[0:4])
		chunkSize := binary.LittleEndian.Uint32(chunkHdr[4:8])

		switch chunkID {
		case "fmt ":
			if chunkSize < 16 {
				return nil, fmt.Errorf("invalid fmt chunk size: %d", chunkSize)
			}
			var fmtBuf [16]byte
			if _, err := io.ReadFull(r, fmtBuf[:]); err != nil {
				return nil, fmt.Errorf("read fmt chunk: %w", err)
			}
			info.AudioFormat = binary.LittleEndian.Uint16(fmtBuf[0:2])
			info.NumChannels = binary.LittleEndian.Uint16(fmtBuf[2:4])
			info.SampleRate = binary.LittleEndian.Uint32(fmtBuf[4:8])
			info.ByteRate = binary.LittleEndian.Uint32(fmtBuf[8:12])
			info.BlockAlign = binary.LittleEndian.Uint16(fmtBuf[12:14])
			info.BitsPerSample = binary.LittleEndian.Uint16(fmtBuf[14:16])

			if info.AudioFormat != 1 && info.AudioFormat != 3 {
				return nil, fmt.Errorf("unsupported WAV audio format: %d", info.AudioFormat)
			}
			if info.NumChannels == 0 || info.SampleRate == 0 || info.BlockAlign == 0 ||
				info.BitsPerSample == 0 || info.BitsPerSample%8 != 0 {
				return nil, errors.New("invalid PCM format parameters")
			}
			hasFmt = true

			skip := int64(chunkSize-16) + int64(chunkSize&1)
			if skip > 0 {
				newOff, err := r.Seek(skip, io.SeekCurrent)
				if err != nil {
					return nil, fmt.Errorf("seek past fmt chunk: %w", err)
				}
				offset = newOff
			} else {
				offset += 16
			}

		case "data":
			info.DataOffset = offset
			dataSize := int64(chunkSize)
			if chunkSize == 0xFFFFFFFF || info.DataOffset+dataSize > fileSize {
				dataSize = fileSize - info.DataOffset
			}
			if dataSize < 0 {
				dataSize = 0
			}
			info.DataSize = dataSize
			hasData = true

			if hasFmt {
				return &info, nil
			}
			skip := int64(chunkSize) + int64(chunkSize&1)
			newOff, err := r.Seek(skip, io.SeekCurrent)
			if err != nil {
				return nil, fmt.Errorf("seek past data chunk: %w", err)
			}
			offset = newOff

		default:
			skip := int64(chunkSize) + int64(chunkSize&1)
			newOff, err := r.Seek(skip, io.SeekCurrent)
			if err != nil {
				return nil, fmt.Errorf("seek past chunk %q: %w", chunkID, err)
			}
			offset = newOff
		}

		if hasFmt && hasData {
			return &info, nil
		}
	}

	if !hasFmt || !hasData {
		return nil, errors.New("missing fmt or data chunk in WAV file")
	}
	return &info, nil
}

func buildWavHeader(info *pcmWavInfo, dataSize uint32) [wavHeaderSize]byte {
	var h [wavHeaderSize]byte
	copy(h[0:4], "RIFF")
	binary.LittleEndian.PutUint32(h[4:8], 36+dataSize)
	copy(h[8:12], "WAVE")
	copy(h[12:16], "fmt ")
	binary.LittleEndian.PutUint32(h[16:20], 16)
	binary.LittleEndian.PutUint16(h[20:22], info.AudioFormat)
	binary.LittleEndian.PutUint16(h[22:24], info.NumChannels)
	binary.LittleEndian.PutUint32(h[24:28], info.SampleRate)
	binary.LittleEndian.PutUint32(h[28:32], info.SampleRate*uint32(info.BlockAlign))
	binary.LittleEndian.PutUint16(h[32:34], info.BlockAlign)
	binary.LittleEndian.PutUint16(h[34:36], info.BitsPerSample)
	copy(h[36:40], "data")
	binary.LittleEndian.PutUint32(h[40:44], dataSize)
	return h
}

// wavSliceReadSeeker presents a virtual, zero-copy WAV file for a [startSeconds, endSeconds]
// slice of an existing PCM WAV file on disk.
type wavSliceReadSeeker struct {
	header    [wavHeaderSize]byte
	data      *io.SectionReader
	pos       int64
	totalSize int64
}

func newWavSliceReadSeeker(f *os.File, fileSize int64, startSeconds, endSeconds float64) (*wavSliceReadSeeker, error) {
	info, err := parsePCMWavHeader(f, fileSize)
	if err != nil {
		return nil, err
	}

	blockAlign := int64(info.BlockAlign)
	totalFrames := info.DataSize / blockAlign

	startFrame := int64(math.Round(startSeconds * float64(info.SampleRate)))
	if startFrame < 0 {
		startFrame = 0
	}
	if startFrame > totalFrames {
		startFrame = totalFrames
	}

	endFrame := int64(math.Round(endSeconds * float64(info.SampleRate)))
	if endFrame < startFrame {
		endFrame = startFrame
	}
	if endFrame > totalFrames {
		endFrame = totalFrames
	}

	sliceOffset := info.DataOffset + startFrame*blockAlign
	sliceDataSize := (endFrame - startFrame) * blockAlign
	if sliceDataSize > math.MaxUint32-36 {
		return nil, errors.New("sliced WAV exceeds 4GB RIFF size limit")
	}

	return &wavSliceReadSeeker{
		header:    buildWavHeader(info, uint32(sliceDataSize)),
		data:      io.NewSectionReader(f, sliceOffset, sliceDataSize),
		pos:       0,
		totalSize: wavHeaderSize + sliceDataSize,
	}, nil
}

func (r *wavSliceReadSeeker) Read(p []byte) (int, error) {
	if r.pos >= r.totalSize {
		return 0, io.EOF
	}
	if len(p) == 0 {
		return 0, nil
	}

	totalRead := 0
	if r.pos < wavHeaderSize {
		n := copy(p, r.header[r.pos:])
		r.pos += int64(n)
		totalRead += n
		p = p[n:]
	}

	if len(p) > 0 && r.pos < r.totalSize {
		n, err := r.data.ReadAt(p, r.pos-wavHeaderSize)
		r.pos += int64(n)
		totalRead += n
		if err != nil && err != io.EOF {
			return totalRead, err
		}
	}

	if totalRead == 0 && r.pos >= r.totalSize {
		return 0, io.EOF
	}
	return totalRead, nil
}

func (r *wavSliceReadSeeker) Seek(offset int64, whence int) (int64, error) {
	var target int64
	switch whence {
	case io.SeekStart:
		target = offset
	case io.SeekCurrent:
		target = r.pos + offset
	case io.SeekEnd:
		target = r.totalSize + offset
	default:
		return 0, fmt.Errorf("invalid whence: %d", whence)
	}

	if target < 0 {
		return 0, errors.New("negative seek position")
	}
	r.pos = target
	return r.pos, nil
}
