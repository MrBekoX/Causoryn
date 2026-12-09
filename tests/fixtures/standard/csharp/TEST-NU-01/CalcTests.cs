using NUnit.Framework;
namespace Calc.Tests;

[TestFixture]
public class CalcTests
{
    public static int[] Source = { 1, 2 };
    [Test] public void Adds() { Assert.That(1 + 2, Is.EqualTo(3)); }
    [TestCase(1, 2)] [TestCase(3, 4)] public void Sums(int a, int b) { Assert.That(a, Is.LessThan(b)); }
    [TestCaseSource(nameof(Source))] public void FromSource(int n) { }
    [Theory] public void TheoryTest([Values(1, 2)] int x) { }
    [Test, Ignore("later")] public void Ignored() { }
    [Test, Explicit] public void Manual() { }
    public void NotATest() { }
}
