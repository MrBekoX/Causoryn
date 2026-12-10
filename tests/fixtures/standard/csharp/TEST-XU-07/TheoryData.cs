using Xunit;
using System.Collections.Generic;
namespace Calc.Tests;

public class DataTests
{
    public static IEnumerable<object[]> Numbers => new[] { new object[] { 1 }, new object[] { 2 } };
    [Theory, MemberData(nameof(Numbers))] public void FromMember(int n) { }
    [Theory, ClassData(typeof(Provider))] public void FromClass(int n) { }
}

public class Provider : IEnumerable<object[]>
{
    public IEnumerator<object[]> GetEnumerator() { yield return new object[] { 1 }; }
    System.Collections.IEnumerator System.Collections.IEnumerable.GetEnumerator() => GetEnumerator();
}
