using System;
using NUnit.Framework;
namespace App.Tests;

public class CalcTests
{
    private static Calculator Make() { return new Calculator(); }
    [Test] public void Adds() { var c = Make(); Assert.That(c.Add(1, 2), Is.EqualTo(3)); }
    [TestCase(2)] public void Twices(int x) { Assert.That(Calculator.Twice(x), Is.EqualTo(4)); }
    [Test] public void InLambda() { Func<int> f = () => Util.Fmt(1).Length; Assert.That(f(), Is.EqualTo(1)); }
}
