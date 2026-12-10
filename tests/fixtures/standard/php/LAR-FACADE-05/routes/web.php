<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

route::get('/lower', [UserController::class, 'index']);
ROUTE::get('/upper', [UserController::class, 'index']);
