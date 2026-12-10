using NUnit.Framework;
namespace Calc.Tests;

[TestFixture(typeof(int))]
[TestFixture(typeof(string))]
public class TypedFixture<T>
{
    [Test] public void Default() { Assert.That(default(T), Is.EqualTo(default(T))); }
}

public class UnboundGeneric<T>
{
    [Test] public void NeverRuns() { }
}
