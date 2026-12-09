<?php
namespace App\Support;

class BaseController
{
    public function index()
    {
        return 'other base';
    }
}

trait Greets
{
    public function show()
    {
        return 'other trait';
    }
}

class InlineBase
{
    public function index()
    {
        return 'other inline';
    }
}
