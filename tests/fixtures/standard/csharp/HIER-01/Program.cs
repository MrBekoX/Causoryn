using System;
namespace H1
{
    public interface IA { }
    public interface IB { }
    public class Base { }
    public class C : Base, IA, IB { }
}
