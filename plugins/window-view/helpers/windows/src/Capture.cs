using System.Runtime.InteropServices;
using System.Threading.Channels;
using Windows.Foundation;
using Windows.Graphics;
using Windows.Graphics.Capture;
using Windows.Graphics.DirectX;
using Windows.Graphics.DirectX.Direct3D11;
using Windows.Graphics.Imaging;
using Windows.Security.Authorization.AppCapabilityAccess;
using Windows.Storage.Streams;
using Windows.UI;
using WinRT;

namespace ApolloWindowView;

/// Windows Graphics Capture of exactly one HWND: other windows never contribute pixels, even when they overlap it.
internal static class Capture
{
    const int MaxBytes = 1 << 20;
    static readonly SemaphoreSlim gate = new(1, 1); // one capture at a time bounds GPU and CPU use
    static IDirect3DDevice? device;

    /// Settings > Privacy & security > Screenshots and apps; read on every request so a revocation applies at once. Never prompts.
    public static bool Allowed() =>
        GraphicsCaptureSession.IsSupported() &&
        AppCapability.Create("graphicsCaptureProgrammatic").CheckAccess() == AppCapabilityAccessStatus.Allowed;

    public static async Task<byte[]> Jpeg(WindowRef window, int maxWidth)
    {
        await gate.WaitAsync();
        try
        {
            device ??= CreateDevice();
            return await Grab(window.Hwnd, maxWidth);
        }
        catch (ApiError) { throw; }
        catch (UnauthorizedAccessException) { throw new ApiError(403, "permission-denied"); }
        catch (Exception e)
        {
            device?.Dispose(); // a lost or removed GPU device is recreated by the next request
            device = null;
            throw new ApiError(500, "capture-failed", e.Message);
        }
        finally { gate.Release(); }
    }

    static async Task<byte[]> Grab(nint hwnd, int maxWidth)
    {
        if (GetWindowDisplayAffinity(hwnd, out var affinity) && affinity != 0)
            throw new ApiError(403, "permission-denied", "the window excludes itself from capture");
        var item = GraphicsCaptureItem.TryCreateFromWindowId(new WindowId((ulong)hwnd)) ?? throw new ApiError(500, "capture-failed", "window cannot be captured");
        using var pool = Direct3D11CaptureFramePool.CreateFreeThreaded(device, DirectXPixelFormat.B8G8R8A8UIntNormalized, 1, item.Size);
        var session = pool.CreateCaptureSession(item);
        var frames = Channel.CreateUnbounded<Direct3D11CaptureFrame>();
        pool.FrameArrived += (p, _) => { if (p.TryGetNextFrame() is { } f && !frames.Writer.TryWrite(f)) f.Dispose(); };
        (SoftwareBitmap Bitmap, SizeInt32 Content)? shot;
        try
        {
            session.IsCursorCaptureEnabled = false;
            session.StartCapture();
            shot = await Next(frames.Reader, TimeSpan.FromSeconds(3));
            if (shot is null)
            {
                // DWM keeps no pixels for a window covered ever since it was shown. One repaint fills them
                // without moving, raising or focusing the window.
                RedrawWindow(hwnd, 0, 0, RDW_INVALIDATE | RDW_ERASE | RDW_FRAME | RDW_ALLCHILDREN);
                try { shot = await Next(frames.Reader, TimeSpan.FromSeconds(1)); }
                catch (OperationCanceledException) { }
            }
        }
        finally
        {
            session.Dispose();
            frames.Writer.Complete();
            while (frames.Reader.TryRead(out var f)) f.Dispose();
        }

        var (bitmap, content) = shot ?? throw new ApiError(409, "window-hidden", "the window has drawn nothing capturable; bring it into view once");
        using (bitmap)
        {
            // The pooled texture keeps its creation size; only ContentSize holds this window's pixels.
            int width = Math.Min(content.Width, bitmap.PixelWidth), height = Math.Min(content.Height, bitmap.PixelHeight);
            if (width < 1 || height < 1) throw new ApiError(409, "window-hidden");
            double scale = Math.Min(1.0, (double)maxWidth / width);
            foreach (var quality in (float[])[0.8f, 0.6f, 0.4f, 0.25f])
                if (await Encode(bitmap, width, height, scale, quality) is { Length: <= MaxBytes } jpeg) return jpeg;
        }
        throw new ApiError(413, "too-large");
    }

    /// The next frame on the CPU, or null when DWM has no pixels for the window (every alpha byte is zero).
    static async Task<(SoftwareBitmap, SizeInt32)?> Next(ChannelReader<Direct3D11CaptureFrame> frames, TimeSpan wait)
    {
        using var timeout = new CancellationTokenSource(wait);
        using var frame = await frames.ReadAsync(timeout.Token);
        var bitmap = await SoftwareBitmap.CreateCopyFromSurfaceAsync(frame.Surface, BitmapAlphaMode.Ignore);
        if (Drawn(bitmap)) return (bitmap, frame.ContentSize);
        bitmap.Dispose();
        return null;
    }

    static unsafe bool Drawn(SoftwareBitmap bitmap)
    {
        using var buffer = bitmap.LockBuffer(BitmapBufferAccessMode.Read);
        using var reference = buffer.CreateReference();
        reference.As<IMemoryBufferByteAccess>().GetBuffer(out var data, out var capacity);
        for (uint i = 3; i < capacity; i += 4)
            if (data[i] != 0) return true;
        return false;
    }

    [ComImport, Guid("5B0D3235-4DBA-4D44-865E-8F1D0E4FD04D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    unsafe interface IMemoryBufferByteAccess { void GetBuffer(out byte* buffer, out uint capacity); }

    static async Task<byte[]> Encode(SoftwareBitmap bitmap, int width, int height, double scale, float quality)
    {
        using var stream = new InMemoryRandomAccessStream();
        var encoder = await BitmapEncoder.CreateAsync(BitmapEncoder.JpegEncoderId, stream,
            [new("ImageQuality", new BitmapTypedValue(quality, PropertyType.Single))]);
        encoder.SetSoftwareBitmap(bitmap);
        var transform = encoder.BitmapTransform;
        transform.InterpolationMode = BitmapInterpolationMode.Fant;
        transform.ScaledWidth = Scaled(bitmap.PixelWidth, scale);
        transform.ScaledHeight = Scaled(bitmap.PixelHeight, scale);
        transform.Bounds = new BitmapBounds { Width = Scaled(width, scale), Height = Scaled(height, scale) }; // crop is applied after scaling
        await encoder.FlushAsync();

        var bytes = new byte[stream.Size];
        using var reader = new DataReader(stream.GetInputStreamAt(0));
        await reader.LoadAsync((uint)bytes.Length);
        reader.ReadBytes(bytes);
        return bytes;
    }

    static uint Scaled(int pixels, double scale) => (uint)Math.Max(1, Math.Round(pixels * scale));

    static IDirect3DDevice CreateDevice()
    {
        const int hardware = 1, warp = 5;
        const uint bgraSupport = 0x20, sdkVersion = 7;
        if (D3D11CreateDevice(0, hardware, 0, bgraSupport, 0, 0, sdkVersion, out var d3d, 0, 0) < 0)
            Marshal.ThrowExceptionForHR(D3D11CreateDevice(0, warp, 0, bgraSupport, 0, 0, sdkVersion, out d3d, 0, 0));
        try
        {
            var iidDxgiDevice = new Guid("54ec77fa-1377-44e6-8c32-88fd5f44c84c");
            Marshal.ThrowExceptionForHR(Marshal.QueryInterface(d3d, in iidDxgiDevice, out var dxgi));
            try
            {
                Marshal.ThrowExceptionForHR(CreateDirect3D11DeviceFromDXGIDevice(dxgi, out var inspectable));
                try { return MarshalInterface<IDirect3DDevice>.FromAbi(inspectable); }
                finally { Marshal.Release(inspectable); }
            }
            finally { Marshal.Release(dxgi); }
        }
        finally { Marshal.Release(d3d); }
    }

    [DllImport("d3d11.dll")]
    static extern int D3D11CreateDevice(nint adapter, int driverType, nint software, uint flags, nint featureLevels, uint featureLevelCount,
        uint sdkVersion, out nint device, nint featureLevel, nint immediateContext);
    [DllImport("d3d11.dll")] static extern int CreateDirect3D11DeviceFromDXGIDevice(nint dxgiDevice, out nint graphicsDevice);
    [DllImport("user32.dll")] static extern bool RedrawWindow(nint hwnd, nint rect, nint region, uint flags);
    [DllImport("user32.dll")] static extern bool GetWindowDisplayAffinity(nint hwnd, out uint affinity);
    const uint RDW_INVALIDATE = 0x1, RDW_ERASE = 0x4, RDW_ALLCHILDREN = 0x80, RDW_FRAME = 0x400;
}
