<?php

class Invoice
{
    public function total(int $cents): string
    {
        return money_format_amount($cents);
    }
}
