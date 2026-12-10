using System;
namespace H5
{
    public class Outer
    {
        public interface IVisitor { }
        public abstract class Node { }
    }
    public class Leaf : Outer.Node, Outer.IVisitor { }
}
