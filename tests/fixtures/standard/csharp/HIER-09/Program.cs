using System;
namespace H9
{
    public class Base(int id) { public int Id { get; } = id; }
    public class Derived(int id, string name) : Base(id) { public string Name { get; } = name; }
}
