using System;
namespace Zoo
{
    public class Animal { public virtual string Sound() { return "..."; } }
    public class Dog : Animal
    {
        public override string Sound() { return base.Sound() + "woof"; }
    }
    public static class Program
    {
        public static void Main() { Dog d = new Dog(); Console.WriteLine(d.Sound()); }
    }
}
