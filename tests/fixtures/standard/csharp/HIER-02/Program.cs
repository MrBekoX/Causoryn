using System;
namespace H2
{
    public interface IRead { }
    public interface IWrite { }
    public interface IReadWrite : IRead, IWrite { }
    public struct Cell : IReadWrite { }
}
