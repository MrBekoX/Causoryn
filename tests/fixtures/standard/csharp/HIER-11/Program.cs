using System;
namespace H11
{
    public interface IClose { void Close(); }
    public class Stream { public void Close() { } }
    public class FileStream2 : Stream, IClose { }
    public abstract class Shape : IComparable<Shape> { public abstract int CompareTo(Shape other); }
}
