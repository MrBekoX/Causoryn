<?php

class Page
{
    public function label(): string
    {
        return (new Slugger())->label();
    }
}
