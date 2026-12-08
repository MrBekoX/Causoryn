<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController as Users;

Route::get('/users', [Users::class, 'index']);
