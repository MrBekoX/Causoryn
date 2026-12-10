<?php

namespace App\Http\Controllers;

class UserController
{
    public function index() { return 'index'; }
    public function show() { return 'show'; }
    public function store() { return 'store'; }
    public function update() { return 'update'; }
    public function destroy() { return 'destroy'; }
    public function create() { return 'create'; }
    public function edit() { return 'edit'; }
    public function __invoke() { return 'invoked'; }
}
