using System;
using Xunit;
namespace App.Tests;

public class CalcTests
{
    private static Calculator Make() { return new Calculator(); }
    [Fact] public void Adds() { var c = Make(); Assert.Equal(3, c.Add(1, 2)); }
    [Fact] public void Twices() { Assert.Equal(4, Calculator.Twice(2)); }
    [Fact] public void InLambda() { Func<int> f = () => Util.Fmt(1).Length; Assert.Equal(1, f()); }
}
