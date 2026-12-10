using System;
namespace H7
{
    public class AppException : Exception { public AppException(string m) : base(m) { } }
    public class Res : IDisposable { public void Dispose() { } }
    public enum Color : byte { Red }
    public struct P { }
}
