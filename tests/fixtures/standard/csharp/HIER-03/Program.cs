using System;
namespace H3
{
    public interface ITagged { }
    public record Animal(string Name);
    public record Dog(string Name, int Age) : Animal(Name);
    public record struct Tag(string V) : ITagged;
}
