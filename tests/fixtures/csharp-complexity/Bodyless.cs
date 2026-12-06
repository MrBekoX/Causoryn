namespace Acme.Cases;

public interface IShape
{
    int Area();

    int Perimeter { get; }
}

public abstract class Base
{
    public abstract int Abstract();

    public abstract int AbstractProperty { get; }

    public static extern int External();
}

public partial class Parted
{
    partial void OnlyDeclared();
}
