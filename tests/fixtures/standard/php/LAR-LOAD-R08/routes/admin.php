<?php

use App\Http\Controllers\BController;
use Illuminate\Support\Facades\Route;

Route::get('/users', [BController::class, 'index']);
