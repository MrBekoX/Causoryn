<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

Route::get('/ping', fn () => 'pong');
Route::post('/echo', static fn (\Illuminate\Http\Request $request) => $request->all());
