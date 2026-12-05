var total = 0;
for (var i = 0; i < 3; i++)
{
    total += Twice(i);
}

int Twice(int n)
{
    return n > 0 ? n * 2 : 0;
}
