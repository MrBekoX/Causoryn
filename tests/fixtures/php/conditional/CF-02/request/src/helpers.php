<?php

function money(int $cents): string
{
    return money_format_amount($cents);
}

function money_format_amount(int $cents): string
{
    return 'pkg v2: ' . number_format($cents / 100, 2);
}
