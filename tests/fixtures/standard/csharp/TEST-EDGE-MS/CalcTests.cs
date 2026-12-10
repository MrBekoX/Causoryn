using System;
using Microsoft.VisualStudio.TestTools.UnitTesting;
namespace App.Tests;

[TestClass]
public class CalcTests
{
    private static Calculator Make() { return new Calculator(); }
    [TestMethod] public void Adds() { var c = Make(); Assert.AreEqual(3, c.Add(1, 2)); }
    [TestMethod] public void Twices() { Assert.AreEqual(4, Calculator.Twice(2)); }
    [TestClass]
    public class Nested
    {
        [TestMethod] public void NestedAdds() { Assert.AreEqual(1, new Calculator().Add(0, 1)); Assert.AreEqual("1", Util.Fmt(1)); }
    }
}
