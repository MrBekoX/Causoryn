using System;
namespace Rec
{
    public record Person(string Name, int Age)
    {
        public string Label() { return Name + Age; }
    }
    public class Use
    {
        public string Go(Person p) { var q = p with { Age = 3 }; return q.Label() + p.ToString(); }
    }
}
